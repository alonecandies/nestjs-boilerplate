# Operations: backup and restore

How each store is backed up and restored, in what order, and what losing one store means for the others.
Related: [Security](SECURITY.md#production-checklist) · [Docker](DOCKER.md) · [Configuration](CONFIGURATION.md) ·
[Observability](OBSERVABILITY.md) · [billing README](../domains/billing/README.md#ledger-immudb).

## How to read this page

- **UNTESTED** marks every step that was not run end to end in this repository. Commands were checked against the
  pinned images' CLIs (Citus 14.2.0 on PostgreSQL 18.4, Cassandra 5.0.9, immudb 1.11.2). Only the immudb hot
  backup and hot restore were taken and restored through them (a probe, see [immudb](#immudb)); no other backup was.
  Rehearse each procedure on a copy of your data before you need it, and write down the time it took.
- The local compose stack is not a production setup ([DOCKER.md](DOCKER.md#what-is-local-only-dont-ship-this-compose-file)).
  Backing up its volumes is only useful for a development database you want to keep.
- Not covered here: Kafka (topics are rebuilt from `docker/kafka/topics.txt`; retention decides what a consumer can
  replay), object storage (use the provider's versioning) and Redis (persist it with AOF; see the Redis item of the
  [production checklist](SECURITY.md#production-checklist)).

| Store            | Holds                                                              | Backup                                          | Loss window is              |
| ---------------- | ------------------------------------------------------------------ | ----------------------------------------------- | --------------------------- |
| Postgres / Citus | identity, billing and ai schemas, outbox rows, the ledger receipts | base backup plus WAL archive, per node          | since the last archived WAL |
| immudb           | the money ledger (append-only; Stripe is the source of the data)   | `immuadmin hot-backup`, or synchronous replicas | since the last backup       |
| Cassandra        | the notifications inbox                                            | `nodetool snapshot`, per node                   | since the last snapshot     |

## Postgres and Citus

One logical database spread over a coordinator and, with the Citus workers, several nodes. A restore is only
consistent when every node recovers to the same point.

**Backup.**

1. A base backup of the coordinator and of every worker (`pg_basebackup`, or your backup tool: pgBackRest, WAL-G,
   a volume snapshot taken with the server in backup mode). UNTESTED.
2. Continuous WAL archiving on every node (`archive_mode = on`, `archive_command` to durable storage off the
   node). Without the WAL archive, a restore can only return to the base backup. UNTESTED.
3. Before each release (and before any migration that rewrites data), on the coordinator as a superuser:

   ```sql
   select citus_create_restore_point('before-release-2026-11-23');
   ```

   It returns an LSN and writes a named restore point into the WAL of the coordinator and of every worker; the
   call itself was run against a coordinator with one worker. Keep the name in the release notes: it is the
   target of step 3 of the restore.

**Restore.** UNTESTED end to end.

1. Stop every app, the migration job and PgBouncer, so nothing writes while the nodes recover.
2. On every node, restore its own base backup into an empty data directory, and set the same target in
   `postgresql.conf`/`recovery` settings: `recovery_target_name = 'before-release-2026-11-23'` (or one
   `recovery_target_time` that every node's WAL covers), `recovery_target_action = 'promote'`, plus the
   `restore_command` for the WAL archive.
3. Start the workers first, then the coordinator. Check that `select * from pg_dist_node` on the coordinator still
   lists the workers' host names and ports; if a worker came back on a new address, repair the entry with
   `citus_update_node`.
4. Compare `<schema>.__drizzle_migrations` with the release you are about to run. Do not start the apps with
   `DATABASE_RUN_MIGRATIONS=true` against a database restored from before a migration you did not intend to
   re-run; run the release job on purpose instead.
5. Start PgBouncer and the apps. Then read the restore order below: the other stores may now be ahead of
   Postgres.

**What a Postgres loss window does.** Rows written after the recovery point are gone: payments, the Stripe event
receipts, outbox rows and, for money, the receipts in `billing.ledger_entry_refs`. Events that the outbox had
already published are in Kafka, so consumers see events for state that no longer exists; consumers deduplicate on
the envelope id, they do not undo. Money is recovered from Stripe, not from Postgres: see the loss windows below.

## Cassandra

Holds only the notifications inbox, so it is the least coupled store. Take a snapshot on **every** node: a snapshot
is node-local.

**Backup.** UNTESTED.

```bash
nodetool snapshot -t before-release-2026-11-23 <keyspace>     # hard links in each table's snapshots/ directory
# optional: --ttl <duration> lets Cassandra clear the snapshot itself
```

Copy each snapshot directory off the node, together with the schema (`DESCRIBE KEYSPACE` output, or the
`schema.cql` Cassandra writes into the snapshot), then clear it with `nodetool clearsnapshot -t <tag>`. A snapshot
holds the data of that moment only; take them on a cadence shorter than the inbox loss you accept.

**Restore.** UNTESTED. The keyspace and tables must exist with the same schema (the apps create them at boot with
`CASSANDRA_RUN_MIGRATIONS=true`, or recreate them from the saved schema).

- Same cluster shape: stop the notifications consumers, put each node's snapshot files in the table directories of
  that node and run `nodetool import <keyspace> <table> <directory>` (or `nodetool refresh <keyspace> <table>`
  after copying into the data directory).
- Different cluster shape, or a different token layout: stream the sstables in with `sstableloader`
  (`-d <contact points> <path>/<keyspace>/<table>`), which writes them through the live ring.
- Then run `nodetool repair` so replicas agree.

**What a Cassandra loss window does.** Inbox rows created after the snapshot are gone, and the Kafka consumer
group has already moved past the events that created them. They are not rebuilt unless you reset the group's
offsets to the snapshot time (`kafka-consumer-groups.sh --reset-offsets --to-datetime …`) while the notifications
consumers are stopped; the consumers deduplicate on the envelope id, and Kafka retention bounds how far back this
works. UNTESTED. Pushes for those events are sent again by such a replay; a mail is not when it was enqueued in
the last 14 days by a replica that runs the version with the mail queue's `mail-sent:<jobId>` marker (see
`libs/mailer/README.md`). A mail enqueued earlier than that, or by an older version (for 14 days after the upgrade
and after a rollback only the old 24 h dedupe applies), is sent again: check the recipients first. Postgres and immudb
do not depend on this store.

## immudb

The ledger is append-only and cannot be edited: a backup is a copy of a history, and a restore returns to an older
history. Apps pin the server's signing key and `billing.ledger_trusted_state` remembers the last verified state, so
a restore needs a step after the data comes back (the re-anchor below).

**Backup.** Pick one, sized to the loss you accept:

- A hot backup on a cadence shorter than that loss, with the server running (probed, see "The restore probe"):

  ```bash
  immuadmin hot-backup <database> -o <file>                        # first: "Backing up transactions from 1 to <n>"
  immuadmin hot-backup <database> -o <later file> --start-tx <n>   # later: a new file, AT the last saved tx
  ```

  `--start-tx` starts the file at a transaction id (inclusive), so a later backup need not copy the whole history
  again. Start it at the last transaction of the previous file, not the one after: the overlap is what lets
  `hot-restore --append` check that the file continues the restored history (it compares that transaction's
  checksum). A file that starts one later is refused on append ("not possible to validate last transaction in DB -
  use --force to override"); `--force` skips the check and was not probed. Write each backup to a new file:
  `hot-backup` refuses an existing one ("file already exists, use --append option to append new data to file").
  Keep the files off the immudb host. The loss window is the time since the last file.

- Or synchronous replication: run a replica and start the primary with `--replication-sync-enabled` and
  `--replication-sync-acks <n>`. A transaction is then acknowledged only after `n` replicas have it, so a lost
  primary loses nothing that was acknowledged. A replica is a second copy, not a backup: it also copies a
  mistake, so keep the hot backups too. UNTESTED.

- `immuadmin backup` (pause the server, copy the data directory, resume) also exists; it stops writes while it
  copies. UNTESTED.

The pinned image has no shell, so run `immuadmin` from the `codenotary/immuadmin` image of the same version (or a
host binary) against the server's gRPC port (3322). Every command needs `immuadmin login immudb` first; it reads
the password from stdin and saves a token file, so give that file a path that outlives the container:

```bash
printf '%s' "$ADMIN_PASSWORD" | docker run --rm -i -u 0 --network <server network> -v <volume>:/work \
  codenotary/immuadmin:1.11.2 -a <server> --tokenfile /work/token login immudb
docker run --rm -i -u 0 --network <server network> -v <volume>:/work \
  codenotary/immuadmin:1.11.2 -a <server> --tokenfile /work/token hot-backup <database> -o /work/<file>
```

(`-u 0` because the image's user cannot write to a fresh volume.)

Against a server with TLS, mount the CA bundle that signed the server certificate and add `-m --servername <name
in the server certificate> --clientcas <CA bundle>` to every command (`-m` is immuadmin's only TLS switch; without
it the command dials plaintext and fails with "error reading server preface: EOF"):

```bash
printf '%s' "$ADMIN_PASSWORD" | docker run --rm -i -u 0 --network <server network> -v <volume>:/work \
  -v <CA dir>:/certs:ro codenotary/immuadmin:1.11.2 -a <server> -m --servername <server name> \
  --clientcas /certs/<CA bundle> --tokenfile /work/token login immudb
```

immuadmin then logs "failed to read credentials" (no client certificate) and goes on. A client pair
(`--certificate <client cert> --pkey <client key>`) must be one the server can verify: a TLS server without
`--clientcas` refused a pair it could not verify ("tls: unknown certificate authority"), and a server started with
`--mtls --clientcas` accepted a pair its CA signed but also a login without one.

Against a server still on immudb's default admin password, `login` prints "logged in" and saves the token, then
asks for a new password on the drained stdin and exits 1 ("unable to change password"); later commands work with
the saved token. Do not leave a restore server on it: the production migrate job refuses
`IMMUDB_ADMIN_PASSWORD=immudb`.

The private signing key (`--signingKey`) is not part of the data. Back it up with your secret store, and restore
the server **with the same key**: the apps pin the public key ([SECURITY.md](SECURITY.md#immudb-state-signing-key)).

**Restore.** Step 2 (hot restore and the migrate job) was probed over plaintext; the re-anchor and the steps after
it are UNTESTED end to end on a restored server.

1. Stop billing-service (or the monolith), so no posting or reconcile run races the restore or the re-anchor. Keep it
   stopped until the re-anchor CLI (step 4) has exited 0 or 3 (the re-anchor committed) or refused `nothing-lost`:
   the CLI runs on its own.
2. Start a fresh immudb with the same `--signingKey` and an empty data directory, and with the deployment's
   production admin password (`IMMUDB_ADMIN_PASSWORD` or `--admin-password`, which the server reads on the first
   start of an empty data directory; not immudb's default) and its TLS settings (`--certificate`, `--pkey`, and
   `--mtls --clientcas` if the deployment verifies client certificates). Run `immuadmin` with the TLS flags above.
   Do **not** create the ledger database: `hot-restore` creates it (as a replica while it writes, then switches it
   back). Check the files first; `--verify-only` takes no database name and writes nothing:

   ```bash
   immuadmin hot-restore --verify-only -i <file>              # "Backup file contains transactions from 1 to <n>"
   immuadmin hot-restore <database> -i <file>                 # "Restored transactions from 1 to <n>"
   immuadmin hot-restore <database> -i <later file> --append --force-replica   # each later file, in order
   ```

   A database that already exists (created by hand, empty) is refused ("database is NOT a replica") unless the
   command adds `--force-replica`; a later file needs `--append --force-replica` for the same reason.

   Or, from `immuadmin backup`, copy the saved data directory back with the server stopped (UNTESTED).

   Then run the app's migrate job once (`node dist/migrate.js` from the billing-service or monolith image, with
   `LEDGER_ENABLED=true`, `IMMUDB_ADMIN_PASSWORD` set to the fresh server's admin password, and the apps'
   `IMMUDB_USERNAME` and `IMMUDB_PASSWORD`). It is needed: users live in the server's system database, which a
   database hot backup does not carry, so after the restore the app user does not exist and its login fails
   ("invalid user name or password"). The job creates the user with SELECT and INSERT only, and leaves the
   restored ledger alone: its journal shows the files as applied, so it applies none and writes no transaction to the
   ledger database (the state the re-anchor reads is still the restored one). A second run is a no-op. It is a
   one-off job, so the apps stay stopped. Run it **after** the restore, never before: once it has created the
   database, `hot-restore` refuses it ("cannot restore to non-empty database without --append flag"; with
   `--append --force-replica`, "checksums for tx … differ").

3. Leave the apps stopped (see "What R5 checks after a re-anchor" below). If one starts anyway, its next
   reconciliation reports `verification_failed` from R5, because the restored history is shorter than the trusted
   state: that alarm is intended and does not clear on its own; the re-anchor clears it. Do not clear or edit
   `billing.ledger_trusted_state` by hand.
4. Re-anchor the trusted state with the audited command. It refuses without a pinned signing key, with an invalid
   state signature, with the ledger off, and when the restored state still extends the trusted one (nothing lost,
   nothing to re-anchor: go to step 5). `LEDGER_ALLOW_UNVERIFIED` does not bypass it.

   ```bash
   node dist/cli/ledger-reanchor.js \
     --database <ledger database> \
     --lost-from <ISO time: the start of the history that was lost> \
     --operator <who runs it> \
     --reason "<why>"
   ```

   The entrypoint is in the monolith and billing-service images. It records an audit row
   (`billing.ledger_reanchors`) and the new state in one transaction, then runs one reconciliation over
   `[lost-from, now - 15 min)`: like the hourly run, it leaves out the last 15 minutes
   (`LEDGER_RECONCILE_GRACE_MS`), whose postings may still be in flight, and the next hourly run covers them.
   A `--lost-from` inside those 15 minutes still re-anchors (audit row and state), but that window is empty, so
   the CLI skips the run, prints `"reconciliation":{"status":"skipped","reason":"lost-from-in-grace"}`, logs
   that the hourly reconciliation covers the window, and exits 0: the lost window is recent, so the next hourly
   run's own window covers it. It first takes the hourly reconciliation's Redis lock (`billing:reconcile-ledger`, from
   the app's `REDIS_URL` and `REDIS_KEY_PREFIX`), so its run never overlaps the cron's; while the cron holds it,
   the CLI tries again every 5 seconds for up to 10 minutes.

5. Start the apps. The CLI's own reconciliation (step 4) reported the entries missing from the restored ledger as
   `verification_failed` and re-enqueued them (R4); once billing-service is up, the posting path posts each one once,
   so the ledger holds one entry per source again. A lost charge whose payment was paid inside the window also shows an R3 `tenant_mismatch` for its ref
   until it is posted again. The next run is clean. Check `ledger_reconciliation_runs_total`, the
   `LedgerReconciliationStale` alert and the discrepancy rows
   ([OBSERVABILITY.md](OBSERVABILITY.md#outbox-ledger-and-ai-alerts)).

   The CLI prints its result as one JSON line (with `reconciliation.runId`, `status` and `failedChecks`) and
   exits with:

   | Code | Meaning                                                                                              | Next step                                                                                                                           |
   | ---- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
   | 0    | Re-anchored, and the reconciliation run succeeded (or was skipped: `--lost-from` inside the grace).  | None (after a skipped run, check the next hourly run).                                                                              |
   | 1    | Refused (nothing written) or failed; the log says why. Redis unreachable for the lock is also 1.     | Fix the cause; run it again (with `--reconcile-only` if the log shows the re-anchor committed: "Ledger trusted state re-anchored"). |
   | 2    | Bad arguments: the usage is printed, nothing is read.                                                | Fix the arguments.                                                                                                                  |
   | 3    | The reconciliation run finished `failed` (the log names the failed checks). The re-anchor committed. | Fix the cause (Stripe for R4, say), then re-run it below.                                                                           |
   | 4    | The reconcile lock stayed held for 10 minutes: nothing was written.                                  | Run the same command again.                                                                                                         |

   A second re-anchor is refused (`nothing-lost`) once the first committed, and the hourly run looks back only
   72 hours, so a failed run over an older window is re-run with `--reconcile-only` and the same flags:

   ```bash
   node dist/cli/ledger-reanchor.js --reconcile-only \
     --database <ledger database> --lost-from <the same ISO time> \
     --operator <who runs it> --reason "<why>"
   ```

   It runs the same reconciliation over `[lost-from, now - 15 min)` under the same lock, writes no audit row, and exits
   with the codes above. It is refused (`reanchor-needed`, exit 1) while the current state does not extend the
   trusted one: re-anchor first. It is also refused (`lost-from-in-grace`, exit 1) while `--lost-from` is inside
   the last 15 minutes: there is nothing to reconcile yet, so run it again once it is older.

`--lost-from` matters: R4 looks at Stripe's balance transactions only inside the window it is given (72 hours back
by default, `LEDGER_RECONCILE_LOOKBACK_HOURS`), so a loss older than that is not re-posted unless the window
covers it. Set it to the time of the oldest entry the backup lacks, or earlier.

**What R5 checks after a re-anchor.** A receipt posted before a re-anchor whose tx id is above the restored state's,
or posted since its `--lost-from`, may name the lost history: R5 verifies it by its entry on every run that lists it,
whatever its tx id. It checks every re-anchor of the database, so a receipt lost in an earlier restore and not posted
again is still verified, and reported, after a later one; once posted again it verifies as before. Three limits stay:

- The rule compares the app clock (the receipt's `posted_at`) with the database clock (the re-anchor row), so a
  posting close to a re-anchor can fall on the wrong side of it when the clocks differ. That is why billing-service
  (or the monolith) stays stopped from step 1 until the re-anchor CLI has finished (step 4).
- A lost-history receipt is verified on every run that lists it, posted again or not. That is by design.
- Only the first run after a re-anchor lists receipts from `--lost-from`; later runs list their own window (72 hours
  back by default). An older receipt that is still not posted again is reported by that first run and is then kept
  only as its stored `verification_failed` finding.

**The restore probe (2026-11-30, `codenotary/immudb:1.11.2`, `codenotary/immuadmin:1.11.2`).** Server A, with a
signing key: the migrate job applied `billing-ledger/001_ledger.sql`; the app user wrote three rows (tx 14);
`hot-backup` saved transactions 1 to 14. Server B, fresh, same key: the app user's login failed; the admin read the
journal and the three rows, and the consistency proof from A's signed state (tx 14) verified with the pinned key.
After the migrate job (applied none, skipped the file, state still tx 14), the app user logged in, read the rows,
inserted one and was refused an UPDATE ("statement requires [UPDATE] privileges"); the proof from A's state still
verified. Server C took the restore without the database created first, then a later file (`--start-tx 14`) with
`--append --force-replica`, with the same results. Server D ran the migrate job before the restore, which then
failed as step 2 says. The servers ran over plaintext with immudb's default admin password, and the migrate step ran
as `runImmudbMigrations` (the immudb half of `dist/migrate.js`, which runs the Postgres migrations first). The TLS
flags, the default-password login and the refusal of an existing backup file were checked on 2026-11-30 against
throwaway servers (server-only TLS, `--mtls --clientcas`, plaintext) with a throwaway CA: login, `database list`
and `hot-backup`, not a restore.

## Restore order and loss windows

Restore in this order, and stop at the first store that did not need it:

1. **Postgres and Citus first.** Every other store is read through Postgres state (payments, receipts, outbox).
   Bring up the database, the roles and PgBouncer, with the apps still stopped.
2. **immudb second, then the re-anchor.** The ledger is checked against Postgres receipts, so Postgres comes first.
   Restore the data, run the migrate job and the re-anchor (the CLI also runs its reconciliation), then start
   billing-service once the CLI has exited 0 or 3 or refused `nothing-lost` (restore steps 1 to 5 above).
3. **Cassandra at any time.** It shares no data with the others and can be restored before, after or in parallel.
4. Start the rest of the apps and check `/health/ready`.

What each store's loss window means for the others:

| Lost                                     | Effect on the others                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres newer rows (immudb is ahead)    | immudb has entries whose receipts in `billing.ledger_entry_refs` are gone. R4 lists the Stripe transactions without a receipt and re-enqueues them; posting finds the entry already in immudb by its id (`replayed`) and records a receipt without a tx id, not a second entry (read from the code, UNTESTED at runtime). The trusted state is below immudb's, so R5 advances normally. |
| immudb newer entries (Postgres is ahead) | Receipts point at entries the restored ledger lacks and the trusted state is above its tip. Re-anchor with `--lost-from` at the start of the gap; reconciliation then re-posts what Stripe lists in that window.                                                                                                                                                                        |
| Both, to different points                | Treat it as the immudb case, with `--lost-from` at the earlier point, and expect payments and receipts after the Postgres point to be recovered from Stripe by hand: resend the webhook events from the Stripe dashboard.                                                                                                                                                               |
| Cassandra                                | Only the inbox: see above. No money and no identity data.                                                                                                                                                                                                                                                                                                                               |

After any restore, write down the recovery point you used for each store, the time the restore took and what you had
to re-run, and keep it with the incident notes.
