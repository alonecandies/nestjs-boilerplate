# @platform/immudb

immudb over gRPC for this repo: the client generated from immudb's `schema.proto` (pinned to server
1.11.2), a session pool with SQL transactions, versioned SQL migrations with provisioning, and
client-side verification of immudb's Merkle proofs. It names no domain.

## Regenerating the client

`bun run --filter @platform/immudb proto:gen` strips the REST/Swagger annotations from
`vendor/immudb-v1.11.2-schema.proto` (`scripts/strip-proto.mjs`) and runs buf with this package's own
`buf.gen.yaml` (ts-proto `outputServices=grpc-js`). `src/generated/**` is committed and checked for drift
in CI. To move to a new immudb version, vendor the new file, update the sha256 in
`test/strip-proto.spec.ts` and `IMMUDB_SERVER_VERSION`, regenerate, and re-run the int specs (error
strings are pinned to the server version).

## Migrations from several runners at once

`runImmudbMigrations` (the migrate job, or every replica booting with `IMMUDB_RUN_MIGRATIONS=true`) is
safe to run concurrently. Statements must be `CREATE TABLE|INDEX ... IF NOT EXISTS`; a runner whose
statement loses to a concurrent one gets a `read-conflict` and runs it again (5 attempts in total), and
the retry is a no-op. Each file is then recorded in `immudb_migrations` in a read-write transaction. A
`duplicate-key` on its INSERT or a `read-conflict` on its commit means another runner wrote first, but
not always this file's row: immudb 1.11.2 also tracks the catalog reads of the transaction, so a table
or index that a concurrent runner creates meanwhile conflicts too. `record()` therefore retries in a new
transaction (6 attempts in total, with 20 ms to 320 ms between them), which sees every committed write:
the row is there (skipped), or the insert commits (applied). The failed transaction is already gone on
the server (immudb 1.11.2 cancels and drops a transaction whose statement fails while it runs, and a
failed commit ends it), so the rollback before a retry is only best-effort cleanup. When the attempts
are spent it throws the first error. `test/immudb-migrations.int-spec.ts` runs six runners at once over
five fresh databases.

## Licences

See `THIRD_PARTY_NOTICES.md`.
